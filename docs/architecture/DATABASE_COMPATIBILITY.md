# Database compatibility

The restructuring adds no migration and changes no table, policy, function or query. Database access moved with the files that hold it.

Added since: `repository_profiles` (migration `20261230120000`). Workers add rows and cannot change them. Owners and admins can change only the three approval columns, and only in their own name. `supabase/tests/repository_profiles.sql` checks this. Without the table, scans still work and no profile is saved, so the migration can run before or after the release.

`live_tests` (migration `20261231120000`): one row per live test. Owners and admins add one, only for a commit whose approval stands and only one at a time per project. Only the worker writes what happened. `supabase/tests/live_tests.sql` checks this. Without the table, the Dynamic tab of AI Triage shows an error and the worker logs a warning every 15 seconds, so run the migration before the release.

- Row-level security stays the main guard. The API uses the signed-in user's client where it did before. Workers use the service role.
- `finding.fingerprint` values are stored, so the way they are made must not change.
- The `database` check applies every migration to an empty database and tests the organisation rules. It never touches staging or production.

## Changes that later work will need

Each needs its own migration, reviewed and tried on staging first.

| Need | For |
|---|---|
| `job_runs`, with owner, lease and state | Jobs that survive a restart and never run twice ([decision 3](ARCHITECTURE_DECISIONS.md)) |
| "Merged" separate from "verified" | Quincy, so that a merge does not count as proof |
| A stored result per finding and commit | Quincy's re-check, and later Soul King. A column for the re-check already exists |
| Tables for immunity tests and the dependency graph | Not designed yet |

`supabase/tests/remediation_state_machine.sql` tests a function that a later migration removed. The check skips it. Deleting the file is the founder's decision.
