# Railway compatibility

The restructuring changes no Railway setting, variable, service or domain. The settings below were read from Railway on 2026-12-29.

| Service | Root | Build | Start | Must stay |
|---|---|---|---|---|
| Backend (API and workers) | `/backend` | `Dockerfile` | `node --input-type=module -e "await import('./dist/worker.js'); await import('./dist/server.js')"` | `dist/worker.js`, `dist/server.js`, `/healthz`, `PORT` |
| Frontend | `/` | `deploy/Dockerfile` | From the image | `frontend/`, `deploy/` |
| Kido | Its repository | `Dockerfile` | `kido serve` | `/v1/*`, `PORT` |
| Lockfile runner | `lockfile-runner/` | `Dockerfile` | From the image | Deployed by hand, not from a branch |
| Redis | | `redis:8.2` | | Queue names, job names and job data |

- A merge into `staging` deploys staging. A merge into `main` deploys production.
- Railway builds the backend from `/backend` alone, so the backend cannot use files outside that folder.
- Jobs waiting in Redis are read by the new version after a deployment, so job data must stay readable.

## Checked on every pull request

`.github/workflows/images.yml` builds every image and starts the backend image with Railway's exact command, a Redis and made-up values, then waits for `/healthz` (`.github/scripts/railway-start.sh`).

## Needs a hosting change, so not part of this work

| Change | Why |
|---|---|
| Separate services for the API and the workers | One restart or crash stops both today |
| Turning on a sandbox for every scan (below) | The code is ready, but it needs a Railway project, a token and three variables, and it costs money per scan |
| An isolated runner for Kido's tests | [Decision 4](ARCHITECTURE_DECISIONS.md) |
| A volume for Kido | A deployment loses unfinished runs |
| Health checks for Kido and the lockfile runner | Their `railway.toml` asks for one, but the live settings do not show it |

## Turning on scan sandboxes

1. `.github/workflows/scan-image.yml` publishes the backend's image for every commit on `staging` and `main`. Make the package public once, in its settings on GitHub.
2. Create a separate Railway project with nothing in it, and an environment for staging and one for production. The backend refuses its own environment.
3. Create a project token for each environment.
4. Set `SCAN_SANDBOX_TOKEN`, `SCAN_SANDBOX_ENVIRONMENT_ID` and `SCAN_SANDBOX_IMAGE` (`ghcr.io/bankai-security/bankai-backend`, no tag) on the backend, on staging first.
5. Run the isolation test plan in [threat-model.md](threat-model.md) before calling scans isolated.

To turn it off, remove the three variables. Sandboxes are billed per minute of use, so a usage limit on that project is wise.

A graceful stop also belongs to the table above. The backend does not handle Railway's stop signal, so a deployment can interrupt a job. That is a code change, but it changes behaviour, so it needs its own pull request.
