# Bankai

Bankai finds vulnerabilities, has them fixed in pull requests and checks the fixes. Start with `docs/architecture/SYSTEM_ARCHITECTURE.md`.

## Never without the founder's explicit approval

- Merge into `staging` or `main`. Both deploy.
- Change Railway settings, variables, domains or services, or anything that costs money.
- Add a migration, or run SQL against staging or production.
- Change, rename, print or commit a secret or a variable name. `backend/.env` stays uncommitted.

This repository is public. Do not write about open weaknesses, customer data or the private playground in code, commits, pull requests or documents.

## Architecture

- `backend/src/modules/` holds the logic. `docs/architecture/MODULE_DEPENDENCIES.md` says which module may use which, and `boundaries.test.ts` enforces it.
- Controllers, routes and jobs call modules. Modules never import them.
- Schrift finds, Quincy verifies, and neither knows the other. Kido is a separate service, reached only through `backend/src/contracts/kido.ts`.
- `backend/dist/server.js` and `backend/dist/worker.js` are Railway's entry points. Do not move `server.ts` or `worker.ts`.
- The backend image is built from `/backend` alone. It cannot use files outside it.
- Do not change how fingerprints are made, queue names or job data. They are stored.
- Never run a customer's code in the backend.
- Never show missing, skipped or partial evidence as passed.

## Working here

- Branch from `staging` and open a pull request into `staging`. `main` receives `staging` only.
- Moving a file: update every import and `vi.mock` path in the same commit. Leave no forwarding file.
- `backend/src/regression/` describes today's behaviour. A failure means behaviour changed; do not edit it to make it pass.
- Changing the Kido contract: follow `docs/architecture/KIDO_INTEGRATION.md`.

| Check | Command (in `backend/`) |
|---|---|
| Types, lint, build | `npm run typecheck`, `npm run lint`, `npm run build` |
| Unit and regression | `npm test` |
| Integration | `npm run test:integration` |
| Against a real Kido | `npm run test:e2e` (needs a Python with Kido's server, set in `KIDO_PYTHON`) |

In `frontend/`: `npm run lint`, `npm test`, `npm run build`.
