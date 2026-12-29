#!/usr/bin/env bash
# Applies every migration to an empty Supabase database in Docker, then runs supabase/tests. The container has no
# network, so this cannot reach staging or production.
set -euo pipefail
export MSYS_NO_PATHCONV=1
name=bankai-database-tests-$$
trap 'docker rm -f "$name" >/dev/null' EXIT
docker create --name "$name" --network none -e POSTGRES_PASSWORD=local-only supabase/postgres:17.12.0.013 >/dev/null
docker cp supabase "$name:/supabase"
docker start "$name" >/dev/null
sql() { docker exec -i -e PGPASSWORD=local-only "$name" psql -h 127.0.0.1 -U "$1" -d postgres -X -q -v ON_ERROR_STOP=1 "${@:2}"; }
for _ in $(seq 60); do sql postgres -c 'select 1' >/dev/null 2>&1 && break; sleep 1; done
sleep 3 # the image restarts the server once after its own setup
# Supabase's storage service creates this table; the image does not include that service.
sql supabase_admin -c "create schema if not exists storage; create table if not exists storage.buckets (id text primary key, name text not null, public boolean default false, file_size_limit bigint, allowed_mime_types text[]); grant all on schema storage to postgres; grant all on storage.buckets to postgres;"
for file in supabase/migrations/*.sql; do
  sql postgres -f "/$file" >/dev/null || { echo "Failed: $file"; exit 1; }
done
echo "Applied $(ls supabase/migrations/*.sql | wc -l) migrations."
failed=0
for file in supabase/tests/*.sql; do
  # Tests remediation_command(), which migration 20261120160000 removed. See docs/architecture/BASELINE.md.
  if [[ $file == */remediation_state_machine.sql ]]; then echo "Skipped (obsolete): $file"; continue; fi
  if sql postgres -f "/$file"; then echo "Passed: $file"; else echo "Failed: $file"; failed=1; fi
done
exit $failed
