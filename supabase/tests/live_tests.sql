-- Who may ask for, read and change a live test. Rolls back at the end.
begin;

insert into auth.users (id, email, raw_user_meta_data) values
  ('00000000-0000-0000-0000-0000000001a1', 'live-owner@test.local', '{}'), ('00000000-0000-0000-0000-0000000001a2', 'live-viewer@test.local', '{}'),
  ('00000000-0000-0000-0000-0000000001a3', 'live-stranger@test.local', '{}');
insert into public.organizations (id, owner_id, name) values ('00000000-0000-0000-0000-0000000001b1', '00000000-0000-0000-0000-0000000001a1', 'Live Org');
insert into public.teams (id, org_id, name) values ('00000000-0000-0000-0000-0000000001c1', '00000000-0000-0000-0000-0000000001b1', 'T1');
insert into public.org_members (org_id, user_id, role, email) values ('00000000-0000-0000-0000-0000000001b1', '00000000-0000-0000-0000-0000000001a2', 'viewer', 'live-viewer@test.local');
insert into public.team_members (team_id, user_id, role, email) values ('00000000-0000-0000-0000-0000000001c1', '00000000-0000-0000-0000-0000000001a2', 'viewer', 'live-viewer@test.local');
insert into public.projects (id, owner_id, name) values ('00000000-0000-0000-0000-0000000001d1', '00000000-0000-0000-0000-0000000001a1', 'Live project');
insert into public.project_teams (project_id, team_id) values ('00000000-0000-0000-0000-0000000001d1', '00000000-0000-0000-0000-0000000001c1');
insert into public.repository_profiles (id, project_id, repository, commit_sha, profiler_version, profile, approval, approved_at) values
  ('00000000-0000-0000-0000-0000000001e1', '00000000-0000-0000-0000-0000000001d1', 'o/r', repeat('a', 40), 2, '{}', '{"apps":[]}', now()),
  ('00000000-0000-0000-0000-0000000001e2', '00000000-0000-0000-0000-0000000001d1', 'o/r', repeat('b', 40), 2, '{}', null, null);

-- The owner asks for one test at a time, for an approved commit, in their own name, and cannot write its result.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000001a1"}', true);
do $$
declare owner uuid := '00000000-0000-0000-0000-0000000001a1'; project uuid := '00000000-0000-0000-0000-0000000001d1';
begin
  begin insert into public.live_tests (project_id, profile_id, repository, commit_sha, requested_by) values (project, '00000000-0000-0000-0000-0000000001e2', 'o/r', repeat('b', 40), owner);
    raise exception 'a commit without an approval was tested';
  exception when insufficient_privilege then null; end;
  begin insert into public.live_tests (project_id, profile_id, repository, commit_sha, requested_by) values (project, '00000000-0000-0000-0000-0000000001e1', 'o/r', repeat('b', 40), owner);
    raise exception 'an approval was used for another commit';
  exception when insufficient_privilege then null; end;
  begin insert into public.live_tests (project_id, profile_id, repository, commit_sha, requested_by) values (project, '00000000-0000-0000-0000-0000000001e1', 'o/r', repeat('a', 40), '00000000-0000-0000-0000-0000000001a2');
    raise exception 'asked in another name';
  exception when insufficient_privilege then null; end;
  begin insert into public.live_tests (project_id, profile_id, repository, commit_sha, requested_by, status, result, finished_at) values (project, '00000000-0000-0000-0000-0000000001e1', 'o/r', repeat('a', 40), owner, 'done', '{}', now());
    raise exception 'a result was made up';
  exception when insufficient_privilege then null; end;
  insert into public.live_tests (project_id, profile_id, repository, commit_sha, requested_by) values (project, '00000000-0000-0000-0000-0000000001e1', 'o/r', repeat('a', 40), owner);
  begin insert into public.live_tests (project_id, profile_id, repository, commit_sha, requested_by) values (project, '00000000-0000-0000-0000-0000000001e1', 'o/r', repeat('a', 40), owner);
    raise exception 'two tests at a time';
  exception when unique_violation then null; end;
  begin update public.live_tests set error = 'x'; raise exception 'the owner changed a test';
  exception when insufficient_privilege then null; end;
end $$;

-- A viewer reads but cannot ask. A stranger sees nothing.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000001a2"}', true);
do $$ begin
  assert (select count(*) from public.live_tests) = 1, 'a viewer can read';
  begin insert into public.live_tests (project_id, profile_id, repository, commit_sha, requested_by)
    values ('00000000-0000-0000-0000-0000000001d1', '00000000-0000-0000-0000-0000000001e1', 'o/r', repeat('a', 40), '00000000-0000-0000-0000-0000000001a2'); raise exception 'a viewer asked for a test';
  exception when insufficient_privilege then null; end;
end $$;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000001a3"}', true);
do $$ begin assert (select count(*) from public.live_tests) = 0, 'a stranger sees nothing'; end $$;

-- The worker saves what happened, never a finished test without a result, and cannot change what was tested.
reset role; set local role service_role;
do $$ begin
  begin update public.live_tests set status = 'done', finished_at = now(); raise exception 'finished without a result';
  exception when check_violation then null; end;
  begin update public.live_tests set commit_sha = repeat('c', 40); raise exception 'the worker changed the commit';
  exception when insufficient_privilege then null; end;
  update public.live_tests set status = 'running', started_at = now();
  update public.live_tests set status = 'done', finished_at = now(), result = '{"apps":[]}';
  assert (select count(*) from public.live_tests where status = 'done') = 1, 'the worker can save a result';
end $$;

rollback;
