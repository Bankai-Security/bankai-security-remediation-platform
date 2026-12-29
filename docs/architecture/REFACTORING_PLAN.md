# Restructuring plan and status

Goal: clear modules without changing what Bankai does or how it is deployed. The work is on `refactor/architecture` in both repositories, in draft pull requests into `staging`.

| Phase | Work | Status |
|---|---|---|
| A | Read-only plan | Done |
| B | [Baseline](BASELINE.md) and regression tests | Done |
| C | Scanning becomes Schrift | Done |
| D | Verification becomes Quincy | Done |
| E | Kido contract, tested against the real service | Done |
| F | Integrations, remediation, tickets, dependency rules, documents | Done |
| G | [Staging validation](STAGING_VALIDATION.md) | Needs approval |

## Changes in behaviour

Everything else only moved. These do change something:
1. A changed script keeps its executable permission (phase E).
2. Python dependencies are read more safely during a scan (pull request 32, included in the branch).
3. Kido's answers are checked against the contract, and differences are logged (pull request 31, included in the branch).

## No compatibility adapters

Files moved without leaving a forwarding file behind. Only `dist/server.js` and `dist/worker.js` are used from outside, and they did not move. Tests replace files by path, so a forwarding file could make a test silently stop replacing the real one.

## Left for later

- Logic still in controllers, and the areas listed in [MODULE_DEPENDENCIES.md](MODULE_DEPENDENCIES.md).
- Hosting changes in [RAILWAY_COMPATIBILITY.md](RAILWAY_COMPATIBILITY.md).
- Database changes in [DATABASE_COMPATIBILITY.md](DATABASE_COMPATIBILITY.md).
