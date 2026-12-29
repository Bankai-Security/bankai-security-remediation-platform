# Schrift: finding vulnerabilities

Schrift scans one exact commit of a repository and returns findings. It lives in `backend/src/modules/schrift/` and runs in the worker, as the code did before. It is a module, not a service.

| Folder | Holds |
|---|---|
| `index.ts` | What the rest of Bankai may use: `scanRepository`, `absenceIsEvidence` and their types |
| `core/` | Fetching the commit, running the scanners, turning results into findings, fingerprints |
| `static/` | Semgrep, Bandit, Gitleaks (and a reader for CodeQL results, which Bankai does not run) |
| `dependency/` | Trivy, npm audit, pip-audit, OSV, and the safe reading of Python requirements |
| `reporting/` | The scan comment on a pull request. The only part that uses the database and GitHub |

## Rules

`backend/src/modules/boundaries.test.ts` enforces these:
- Modules do not import controllers, routes, middleware or jobs.
- The rest of Bankai imports only `index.ts` and `reporting/`.
- Outside `reporting/`, Schrift uses no database, settings or GitHub client. It takes types and the logger from `lib/`.
- Schrift and Quincy do not import each other.

Fingerprints are stored in customers' projects, so the way `core/finding.ts` makes them must not change.

## Adding a scanner

1. Add a file to `static/` or `dependency/` with the scanner's arguments and a function that reads its output.
2. Register the function in `core/normalize.ts` and start the scanner in `core/scan.ts`.
3. Install a pinned version in `backend/Dockerfile`.
4. Add its output to `backend/src/regression/repo-scan.test.ts`.

A scanner must never run the repository's code or read its settings as instructions.

## Not done yet

- Scans still run in the same container as Bankai's API, next to its settings. They need their own runner, which is a hosting change.
- `NormalizedFinding` is still defined in `lib/csv-ingest.ts`. It moves with the findings code in phase F.
- Comparing findings and creating tickets (`lib/repo-scan.ts`) is not part of Schrift and stays outside it.
