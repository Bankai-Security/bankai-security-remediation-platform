-- Newer Supabase projects no longer grant SELECT/INSERT/UPDATE/DELETE on new
-- public tables to the API roles: their default privileges give anon,
-- authenticated and service_role only TRUNCATE/REFERENCES/TRIGGER/MAINTAIN.
-- Earlier migrations were written against the older defaults (all privileges,
-- with RLS deciding access), so on a newly created project the backend got
-- "permission denied" on every table those migrations did not grant explicitly.
--
-- Restore the older defaults only where a role still holds exactly what the
-- newer default gives (TRUNCATE without SELECT). Tables a migration locked down
-- on purpose (revoke all, then specific grants) never match that pattern, so
-- they are left alone. On a project created with the older defaults every
-- table already has SELECT, so this migration changes nothing there.

do $$
declare
  t record;
  r text;
begin
  for t in
    select c.oid, format('%I.%I', n.nspname, c.relname) as name
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm')
  loop
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if has_table_privilege(r, t.oid, 'truncate')
         and not has_table_privilege(r, t.oid, 'select') then
        execute format('grant select, insert, update, delete on %s to %I', t.name, r);
      end if;
    end loop;
  end loop;

  -- Sequences nobody has granted or revoked anything on (ACL still null).
  -- local_runner_events_id_seq is revoked on purpose and has a non-null ACL.
  for t in
    select format('%I.%I', n.nspname, c.relname) as name
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'S' and c.relacl is null
  loop
    execute format('grant usage, select on sequence %s to anon, authenticated, service_role', t.name);
  end loop;
end
$$;

-- Tables and sequences later migrations create get the older defaults too.
alter default privileges for role postgres in schema public
  grant select, insert, update, delete on tables to anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  grant usage, select on sequences to anon, authenticated, service_role;
