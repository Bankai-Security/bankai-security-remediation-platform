# Schrift: finding vulnerabilities

Schrift scans one exact commit of a repository and returns findings. It lives in `backend/src/modules/schrift/` and runs in the worker, as the code did before. It is a module, not a service.

| Folder | Holds |
|---|---|
| `index.ts` | What the rest of Bankai may use: `scanRepository`, `absenceIsEvidence`, `npmLockfileWasRead` and their types |
| `core/` | Fetching the commit, running the scanners, turning results into findings, fingerprints |
| `static/` | Semgrep, Bandit, Gitleaks (and a reader for CodeQL results, which Bankai does not run) |
| `dependency/` | Trivy, npm audit, pip-audit, OSV, and the safe reading of Python requirements |
| `reporting/` | The scan comment on a pull request. The only part that uses the database and GitHub |

## Rules

`backend/src/modules/boundaries.test.ts` enforces these:
- Modules do not import controllers, routes, middleware or jobs.
- The rest of Bankai imports only `index.ts` and `reporting/`.
- Outside `reporting/`, Schrift uses no database, settings or GitHub client. It takes types from `findings` and `integrations`, and the logger from `lib/`.
- Schrift and Quincy do not import each other.

Fingerprints are stored in customers' projects, so the way `core/finding.ts` makes them must not change.

## Adding a scanner

1. Add a file to `static/` or `dependency/` with the scanner's arguments and a function that reads its output.
2. Register the function in `core/normalize.ts` and start the scanner in `core/scan.ts`.
3. If it only mentions files it could not read, or says which it read, add it to `core/files-read.ts`. Otherwise a fix that breaks a file looks like a fix that works.
4. Install a pinned version in `backend/Dockerfile`.
5. Add its output to `backend/src/regression/repo-scan.test.ts`.

A scanner must never run the repository's code or read its settings as instructions.

## Not done yet

- A runner of their own for scans ([decision 4](ARCHITECTURE_DECISIONS.md)), which is a hosting change.
- Dynamic scanning, interactive scanning and matching findings between them. [MODULE_DEPENDENCIES.md](MODULE_DEPENDENCIES.md) says where they go.

Comparing a scan with earlier findings and updating tickets is not Schrift's work. That is `modules/orchestration/repo-scan.ts`.
