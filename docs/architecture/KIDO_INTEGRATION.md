# How Bankai works with Kido

Kido writes fixes. It is a separate Python service in its own [repository](https://github.com/Bankai-Security/kido-coding-agent). Bankai reaches it over HTTP only, never imports its code, and runs without it when `KIDO_URL` is not set.

## Who does what

Kido clones one exact commit, edits it, and returns the changed files with what it checked. Bankai treats that as a claim, not proof. It refuses changes for another commit, unsafe paths, pipeline files and files that moved on, then commits and opens the pull request itself. Kido never pushes.

## The contract

`backend/src/contracts/kido.ts` is the only definition. `kido-v1.schema.json` is generated from it (`UPDATE_CONTRACTS=1 npm test`), and Kido's repository keeps a copy in `tests/contracts/`.

| Request | Answer |
|---|---|
| `GET /v1/capabilities` | API version, run options, whether commands can run in a sandbox |
| `POST /v1/runs` | 202 with the run's id |
| `GET /v1/runs/{id}/result` | 202 while `starting`, `running` or `interrupted`; 200 with the result |
| `POST /v1/runs/{id}/resume` | 202. Sends the repository token again, because Kido never stores it |
| `POST /v1/runs/{id}/cancel` | The run |

Every refusal is `{"error": "..."}`. New optional fields raise the minor version. Removing or changing a field needs a new major version, which Bankai refuses until it is updated.

## Changing the contract

1. Change `kido.ts` and regenerate the schema.
2. Copy the schema to Kido's `tests/contracts/` and make Kido's tests pass.
3. Release Kido first, then Bankai.

## Tests

| Test | Checks |
|---|---|
| `backend/src/contracts/` | The schema is current and tolerates older and newer Kido versions |
| `backend/e2e/` | Bankai's real client against the real Kido service, at the version in Kido's `main` branch, with a scripted model: a fix, a wrong token, a refusal, a missing commit, an unknown run, a timeout, and a restart in the middle of a run |
| Kido's `tests/test_contract.py` | Kido's answers against Bankai's schema |

They do not cover whether a real AI model finds a fix.

## Known limits

- Kido has no command sandbox in production, so it cannot run tests there. Bankai labels those fixes "Not tested".
- Kido has no storage volume in production. A redeploy loses unfinished runs instead of resuming them, and Bankai asks for a retry. A volume is a hosting change.
- A result that breaks the contract is logged, not refused, so that older Kido versions keep working.
- Kido drops a lesson over 4,000 characters, counting an accented or non-Latin character as six or more. Bankai counts it as one, so it can send a lesson that Kido ignores. Lessons are only hints.
