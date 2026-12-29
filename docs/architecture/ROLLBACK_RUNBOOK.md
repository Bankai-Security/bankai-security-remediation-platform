# Rollback

No step here needs a database change. Data written by the new version can be read by the old one, because tables, queues and job data are the same.

| State | How to go back |
|---|---|
| Nothing merged | Close the draft pull requests. Nothing was deployed |
| Merged into `staging` | Redeploy the previous version in Railway, which takes effect first. Then revert the merge with a pull request into `staging` |
| Released to `main` | The same, on production |

Starting points:

| Repository | `staging` | `main` |
|---|---|---|
| Bankai | `228a7ad4` | `d1ac9420` |
| Kido | `f2f954a` | `b45b9be` |

## Order

1. Decide which service is broken. Bankai and Kido can be rolled back separately.
2. Redeploy the previous version of that service.
3. Check `/healthz` (Bankai) or `/v1/health` (Kido), then sign in and open a project.
4. Look for failed jobs. Interrupted fixes show an error on the ticket and can be started again there.
5. Revert the merge, so that the next deployment does not bring the problem back.

Reverting Bankai to its starting point also removes the safer Python dependency scan. Prefer to fix forward, or revert only the commit that broke.

On the branch, each phase is its own commit. Later phases build on earlier ones, so revert the newest first.
